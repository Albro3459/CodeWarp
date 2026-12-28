import { expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as NodeEvents from "node:events";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes a Node server factory
import * as NodeHttp from "node:http";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as WarpHost from "./WarpHost.ts";
import * as WarpHttp from "./WarpHttp.ts";

const layerAuth = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateWebSocketUpgrade: () =>
      authError
        ? Effect.fail(authError)
        : Effect.succeed({
            sessionId: AuthSessionId.make("test"),
            subject: "test",
            method: "browser-session-cookie",
            scopes,
          }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

const layerSessions = (invalidated: Effect.Effect<void> = Effect.never) =>
  Layer.succeed(SessionStore.SessionStore, {
    awaitInvalidation: () => invalidated,
  } as unknown as SessionStore.SessionStore["Service"]);

const webHandler = (
  host: WarpHost.WarpHost["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        WarpHttp.layer.pipe(
          Layer.provideMerge(Layer.succeed(WarpHost.WarpHost, host)),
          Layer.provideMerge(layerAuth(scopes, authError)),
          Layer.provideMerge(layerSessions()),
          Layer.provideMerge(NodeHttpPlatform.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  ).pipe(
    Effect.map(
      ({ handler }) =>
        (path: string, init?: RequestInit) =>
          Effect.promise(() => handler(new Request(`http://t3.test${path}`, init))),
    ),
  );

const untouchedHost = WarpHost.WarpHost.of({
  hostPage: Effect.die("hostPage must not run"),
  bundleFile: () => Effect.die("bundleFile must not run"),
  ensure: Effect.die("ensure must not run"),
  awaitReplaced: () => Effect.die("awaitReplaced must not run"),
  closeThread: () => Effect.die("closeThread must not run"),
});

const makeHost = (env: Record<string, string>, start?: WarpHost.StartPtyHost) =>
  WarpHost.make(start).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
  );

const listen = (server: NodeWS.WebSocketServer) =>
  Effect.gen(function* () {
    if (!server.address())
      yield* Effect.promise(
        () => new Promise<void>((resolve) => server.once("listening", resolve)),
      );
    const address = server.address();
    if (typeof address !== "object" || !address) throw new Error("Missing daemon port");
    return address.port;
  });

const fakeDaemon = (options?: NodeWS.ServerOptions) =>
  Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocketServer({ port: 0, ...options })),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of server.clients) client.terminate();
            server.close(() => resolve());
          }),
      ),
  );

const serveProxy = (
  ptyBaseUrl: string,
  invalidated?: Effect.Effect<void>,
  replaced: Effect.Effect<void> = Effect.never,
) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      HttpRouter.serve(WarpHttp.layer, { disableListenLog: true }).pipe(
        // T3's server negotiates permessage-deflate on every socket
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, {
            port: 0,
            websocket: { perMessageDeflate: true },
          }),
        ),
        Layer.provide(
          Layer.succeed(WarpHost.WarpHost, {
            ...untouchedHost,
            ensure: Effect.succeed({ ptyBaseUrl }),
            awaitReplaced: () => replaced,
          }),
        ),
        Layer.provide(layerAuth([AuthTerminalOperateScope])),
        Layer.provide(layerSessions(invalidated)),
      ),
    );
    return HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address).replace(
      /^http/,
      "ws",
    );
  });

const openClient = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      const closed = new Promise<{ code: number; opened: boolean }>((resolve) => {
        let opened = false;
        socket.addEventListener("open", () => {
          opened = true;
        });
        socket.addEventListener("close", ({ code }) => resolve({ code, opened }));
        // Node 22's WebSocket fires only `error` when the handshake doesn't upgrade, with no `close`
        socket.addEventListener("error", () => resolve({ code: 1006, opened }));
      });
      return { socket, closed };
    }),
    ({ socket }) => Effect.sync(() => socket.close()),
  );

it.effect("requires terminal:operate for the page, bundle, PTY and lease routes", () =>
  Effect.gen(function* () {
    const anonymous = yield* webHandler(
      untouchedHost,
      [],
      new EnvironmentAuth.ServerAuthMissingCredentialError({}),
    );
    const viewer = yield* webHandler(untouchedHost, [AuthOrchestrationOperateScope]);
    for (const [path, headers] of [
      ["/api/warp/", {}],
      ["/api/warp/bundle/assets/client/wasm/warp.js", {}],
      ["/api/warp/pty", { upgrade: "websocket" }],
      ["/api/warp/lease", { upgrade: "websocket" }],
    ] as const) {
      expect((yield* anonymous(path, { headers })).status).toBe(401);
      expect((yield* viewer(path, { headers })).status).toBe(403);
    }
  }),
);

it.effect("pulls from the daemon only while the browser socket holds under 1 MiB", () =>
  Effect.gen(function* () {
    const transport = Object.assign(new NodeEvents.EventEmitter(), { writableLength: 0 });
    const waits = yield* Queue.unbounded<void>();
    transport.on("newListener", (event) => {
      if (event === "drain") Queue.offerUnsafe(waits, undefined);
    });
    let pulls = 0;
    const chunk = new Uint8Array(512 * 1024);
    const pump = yield* Effect.forkChild(
      WarpHttp.pumpWithBackpressure(
        Effect.sync(() => {
          pulls++;
          return [chunk] as const;
        }),
        (chunks) =>
          Effect.sync(() => {
            for (const written of chunks) transport.writableLength += written.length;
          }),
        transport,
      ),
    );
    yield* Queue.take(waits);
    expect(pulls).toBe(2);
    expect(transport.writableLength).toBe(1024 * 1024);

    transport.writableLength = 0;
    transport.emit("drain");
    yield* Queue.take(waits);
    expect(pulls).toBe(4);

    yield* Fiber.interrupt(pump);
    expect(transport.listenerCount("drain")).toBe(0);
  }),
);

it.effect("proxies frames to the daemon with its token and none of the client's credentials", () =>
  Effect.gen(function* () {
    const daemon = yield* fakeDaemon();
    const port = yield* listen(daemon);
    const requested: Array<string | undefined> = [];
    daemon.on("connection", (socket, request) => {
      requested.push(request.url);
      socket.send('{"session":"s1"}');
      socket.on("message", (data, isBinary) => {
        if (isBinary) socket.send(data, { binary: true });
        else socket.close(4404, "unknown session");
      });
    });
    const origin = yield* serveProxy(`ws://127.0.0.1:${port}/create?token=daemon-secret`);
    const { socket, closed } = yield* openClient(
      `${origin}/api/warp/pty?shell=zsh&wsTicket=ticket&dpop=proof&token=forged&num_rows=24`,
    );
    const frames: Array<string | number[]> = [];
    let extensions: string | undefined;
    socket.addEventListener("open", () => {
      extensions = socket.extensions;
    });
    socket.addEventListener("message", ({ data }) => {
      frames.push(typeof data === "string" ? data : Array.from(new Uint8Array(data)));
      if (frames.length === 1) socket.send(Uint8Array.of(1, 2, 3));
      else socket.send('{"close":true}');
    });

    expect(yield* Effect.promise(() => closed)).toEqual({ code: 4404, opened: true });
    expect(frames).toEqual(['{"session":"s1"}', [1, 2, 3]]);
    expect(requested).toEqual(["/create?token=daemon-secret&shell=zsh&num_rows=24"]);
    // Frames waiting for zlib would hide from the pull rule
    expect(extensions).toBe("");
  }),
);

it.effect("refuses the browser's socket when the daemon refuses the connection", () =>
  Effect.gen(function* () {
    const daemon = yield* fakeDaemon({ verifyClient: (_info, done) => done(false, 401) });
    const port = yield* listen(daemon);
    const origin = yield* serveProxy(`ws://127.0.0.1:${port}/create?token=stale`);
    const { closed } = yield* openClient(`${origin}/api/warp/pty?shell=zsh`);
    expect((yield* Effect.promise(() => closed)).opened).toBe(false);
  }),
);

it.effect("closes the PTY socket and the lease when the session is revoked", () =>
  Effect.gen(function* () {
    for (const route of ["/api/warp/pty?shell=zsh", "/api/warp/lease"]) {
      const daemon = yield* fakeDaemon();
      const port = yield* listen(daemon);
      const daemonClosed = Promise.withResolvers<void>();
      daemon.on("connection", (socket) => socket.on("close", () => daemonClosed.resolve()));
      const revoked = yield* Deferred.make<void>();
      const origin = yield* serveProxy(
        `ws://127.0.0.1:${port}/create?token=daemon-secret`,
        Deferred.await(revoked),
      );
      const { socket, closed } = yield* openClient(`${origin}${route}`);
      yield* Effect.promise(
        () => new Promise((resolve) => socket.addEventListener("open", resolve)),
      );
      yield* Deferred.succeed(revoked, undefined);
      expect((yield* Effect.promise(() => closed)).opened).toBe(true);
      yield* Effect.promise(() => daemonClosed.promise);
    }
  }),
);

it.effect("proxies the lease to the daemon's /lease with its token", () =>
  Effect.gen(function* () {
    const daemon = yield* fakeDaemon();
    const port = yield* listen(daemon);
    const requested: Array<string | undefined> = [];
    const received: Array<string> = [];
    daemon.on("connection", (socket, request) => {
      requested.push(request.url);
      socket.on("message", (data) => {
        received.push(data.toString());
        if (received.length === 2) socket.close(1000);
      });
    });
    const origin = yield* serveProxy(`ws://127.0.0.1:${port}/create?token=daemon-secret`);
    const { socket, closed } = yield* openClient(`${origin}/api/warp/lease?token=forged`);
    socket.addEventListener("open", () => {
      socket.send('{"panes":["ab12"]}');
      socket.send("{}");
    });

    expect(yield* Effect.promise(() => closed)).toEqual({ code: 1000, opened: true });
    expect(requested).toEqual(["/lease?token=daemon-secret"]);
    expect(received).toEqual(['{"panes":["ab12"]}', "{}"]);
  }),
);

it.effect("closes the lease when a new daemon starts, so the page reconnects to it", () =>
  Effect.gen(function* () {
    const daemon = yield* fakeDaemon();
    const port = yield* listen(daemon);
    const daemonClosed = Promise.withResolvers<void>();
    daemon.on("connection", (socket) => socket.on("close", () => daemonClosed.resolve()));
    const replaced = yield* Deferred.make<void>();
    const origin = yield* serveProxy(
      `ws://127.0.0.1:${port}/create?token=daemon-secret`,
      undefined,
      Deferred.await(replaced),
    );
    const { socket, closed } = yield* openClient(`${origin}/api/warp/lease`);
    yield* Effect.promise(() => new Promise((resolve) => socket.addEventListener("open", resolve)));
    yield* Deferred.succeed(replaced, undefined);
    expect(yield* Effect.promise(() => closed)).toEqual({ code: 1012, opened: true });
    yield* Effect.promise(() => daemonClosed.promise);
  }),
);

const PING = Uint8Array.of(0x89, 0x00);

// The TCP socket under a lease, with ws's own data listener on it
const fakeLeaseTransport = () => {
  const writes: Array<Uint8Array> = [];
  const wsListener = () => undefined;
  const transport = Object.assign(new NodeEvents.EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writes,
    wsListener,
    write: (chunk: Uint8Array) => writes.push(chunk),
  });
  transport.on("data", wsListener);
  return transport;
};

it.effect("pings the lease every 30 s, and ends it once the browser has been silent 60 s", () =>
  Effect.gen(function* () {
    const transport = fakeLeaseTransport();
    const heartbeat = yield* Effect.forkChild(WarpHttp.leaseHeartbeat(transport, () => false));
    yield* TestClock.adjust("30 seconds");
    expect(transport.writes).toEqual([PING]);

    // A pong, or the page's {}, 30 s in
    transport.emit("data");
    yield* TestClock.adjust("30 seconds");
    expect(transport.writes).toEqual([PING, PING]);
    yield* TestClock.adjust("29 seconds");
    expect(heartbeat.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(heartbeat);
    expect(transport.writes).toEqual([PING, PING]);
    expect(transport.listeners("data")).toEqual([transport.wsListener]);
  }),
);

it.effect("writes no ping once the lease starts closing", () =>
  Effect.gen(function* () {
    const closings = {
      "a close frame we send": (_: ReturnType<typeof fakeLeaseTransport>, close: () => void) =>
        close(),
      "the browser's close frame": (transport: ReturnType<typeof fakeLeaseTransport>) =>
        transport.off("data", transport.wsListener),
      "the socket ending": (transport: ReturnType<typeof fakeLeaseTransport>) => {
        transport.writableEnded = true;
      },
      "a socket error": (transport: ReturnType<typeof fakeLeaseTransport>) =>
        transport.emit("error"),
      "the socket closing": (transport: ReturnType<typeof fakeLeaseTransport>) =>
        transport.emit("close"),
    };
    for (const [how, startClosing] of Object.entries(closings)) {
      const transport = fakeLeaseTransport();
      let closing = false;
      const heartbeat = yield* Effect.forkChild(WarpHttp.leaseHeartbeat(transport, () => closing));
      yield* TestClock.adjust("30 seconds");
      startClosing(transport, () => {
        closing = true;
      });
      yield* TestClock.adjust("2 minutes");
      expect(transport.writes, how).toEqual([PING]);
      // The close in progress ends the lease, not the heartbeat
      expect(heartbeat.pollUnsafe(), how).toBeUndefined();
      yield* Fiber.interrupt(heartbeat);
    }
  }),
);

it.effect("closes a silent lease and its daemon socket", () =>
  Effect.gen(function* () {
    const daemon = yield* fakeDaemon();
    const port = yield* listen(daemon);
    const daemonClosed = Promise.withResolvers<void>();
    const listed = Promise.withResolvers<void>();
    daemon.on("connection", (socket) => {
      socket.on("message", () => listed.resolve());
      socket.on("close", () => daemonClosed.resolve());
    });
    const origin = yield* serveProxy(`ws://127.0.0.1:${port}/create?token=daemon-secret`);
    // A client gone without closing: it never answers a ping
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeWS.WebSocket(`${origin}/api/warp/lease`, { autoPong: false })),
      (socket) => Effect.sync(() => socket.terminate()),
    );
    let pings = 0;
    const pinged = Promise.withResolvers<void>();
    client.on("ping", () => {
      pings++;
      pinged.resolve();
    });
    const closed = new Promise<number>((resolve) => client.on("close", resolve));
    yield* Effect.promise(() => new Promise((resolve) => client.once("open", resolve)));
    client.send('{"panes":[]}');
    // The list reached the daemon, so the lease's heartbeat runs
    yield* Effect.promise(() => listed.promise);

    yield* TestClock.adjust("30 seconds");
    yield* Effect.promise(() => pinged.promise);
    yield* TestClock.adjust("30 seconds");
    yield* Effect.promise(() => closed);
    yield* Effect.promise(() => daemonClosed.promise);
    expect(pings).toBe(1);
  }),
);

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-http-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("Warp page and bundle", (it) => {
  it.effect("serves the brotli copy with the raw size and rejects paths out of the bundle", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-bundle-" });
      const bundleDir = path.join(root, "bundle");
      const panelwarpDir = path.join(root, "panelwarp");
      const wasmDir = path.join(bundleDir, "assets", "client", "wasm");
      yield* fs.makeDirectory(wasmDir, { recursive: true });
      yield* fs.makeDirectory(panelwarpDir);
      yield* fs.writeFileString(path.join(root, "secret.txt"), "secret");
      yield* fs.writeFileString(path.join(wasmDir, "warp_bg.wasm"), "raw wasm bytes");
      yield* fs.writeFileString(path.join(wasmDir, "warp_bg.wasm.br"), "brotli");
      yield* fs.writeFileString(path.join(wasmDir, "warp.js"), "export {}");
      yield* fs.symlink(path.join(root, "secret.txt"), path.join(wasmDir, "link.txt"));
      const host = yield* makeHost({
        T3CODE_WARP_BUNDLE_DIR: bundleDir,
        T3CODE_PANELWARP_DIR: panelwarpDir,
      });
      const request = yield* webHandler(host, [AuthTerminalOperateScope]);
      const wasm = "/api/warp/bundle/assets/client/wasm/warp_bg.wasm";

      const brotli = yield* request(wasm, { headers: { "accept-encoding": "gzip, br" } });
      expect(brotli.status).toBe(200);
      expect(brotli.headers.get("content-encoding")).toBe("br");
      expect(brotli.headers.get("x-decoded-length")).toBe("14");
      expect(brotli.headers.get("content-type")).toBe("application/wasm");
      expect(yield* Effect.promise(() => brotli.text())).toBe("brotli");
      const etag = brotli.headers.get("etag")!;
      const unchanged = yield* request(wasm, {
        headers: { "accept-encoding": "br", "if-none-match": etag },
      });
      expect(unchanged.status).toBe(304);

      for (const acceptEncoding of ["gzip", "gzip, br;q=0"]) {
        const raw = yield* request(wasm, { headers: { "accept-encoding": acceptEncoding } });
        expect(raw.headers.get("content-encoding")).toBeNull();
        expect(raw.headers.get("x-decoded-length")).toBeNull();
        expect(raw.headers.get("cache-control")).toBe("no-cache, no-transform");
        expect(yield* Effect.promise(() => raw.text())).toBe("raw wasm bytes");
      }

      // A brotli copy older than the raw file is from an earlier build
      yield* fs.utimes(path.join(wasmDir, "warp_bg.wasm.br"), 0, 0);
      const stale = yield* request(wasm, { headers: { "accept-encoding": "br" } });
      expect(stale.headers.get("content-encoding")).toBeNull();
      expect(yield* Effect.promise(() => stale.text())).toBe("raw wasm bytes");

      for (const escape of [
        "/api/warp/bundle/assets/client/wasm/link.txt",
        "/api/warp/bundle/assets/..%2F..%2F..%2F..%2Fsecret.txt",
        "/api/warp/bundle/%2e%2e/secret.txt",
        "/api/warp/bundle/assets/%2e%2e%2f%2e%2e%2f..%2fsecret.txt",
        `/api/warp/bundle/${encodeURIComponent(path.join(root, "secret.txt"))}`,
        "/api/warp/bundle//etc/hosts",
      ]) {
        expect((yield* request(escape)).status).toBe(404);
      }
    }),
  );

  it.effect("answers 503 for the host page until Warp is configured", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const unset = yield* webHandler(yield* makeHost({}), [AuthTerminalOperateScope]);
      expect((yield* unset("/api/warp/", { method: "HEAD" })).status).toBe(503);

      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-page-" });
      yield* fs.makeDirectory(path.join(root, "panelwarp", "media"), { recursive: true });
      yield* fs.writeFileString(path.join(root, "panelwarp", "media", "t3-host.html"), "<p>");
      const configured = yield* webHandler(
        yield* makeHost({
          T3CODE_WARP_BUNDLE_DIR: root,
          T3CODE_PANELWARP_DIR: `${root}/panelwarp`,
        }),
        [AuthTerminalOperateScope],
      );
      const page = yield* configured("/api/warp/");
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
      expect(page.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(page.headers.get("cache-control")).toBe("no-cache");
      expect(page.headers.get("x-content-type-options")).toBe("nosniff");
      expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    }),
  );
});
