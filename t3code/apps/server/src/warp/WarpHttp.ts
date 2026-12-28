import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as WarpHost from "./WarpHost.ts";

const WARP_ROUTE_PREFIX = "/api/warp";
const BUNDLE_ROUTE_PREFIX = `${WARP_ROUTE_PREFIX}/bundle/`;
const BROWSER_BUFFER_LIMIT = 1024 * 1024;
const STRIPPED_PTY_PARAMS = new Set(["token", "wsTicket", "dpop"]);

// The `ws` package pauses reads once Effect's reader holds 64 KiB nobody pulled. Node's global
// WebSocket cannot pause, so a slow browser would never slow the daemon down. As in
// DeviceHubProxy, Effect drops its listeners before closing a socket that is still connecting,
// and the `error` ws then emits would exit the server.
const upstreamWebSocketConstructor = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.gen(function* () {
    const make = yield* Socket.WebSocketConstructor;
    return (url, options) => {
      const socket = make(url, options);
      socket.addEventListener("error", () => undefined);
      return socket;
    };
  }),
).pipe(Layer.provide(NodeWS.layerWebSocketConstructor));

// Any `br` coding the browser has not refused with q=0
const acceptsBrotli = (header: string | undefined) =>
  (header ?? "").split(",").some((coding) => {
    const [name, ...params] = coding.split(";").map((part) => part.trim().toLowerCase());
    return name === "br" && !params.some((param) => /^q=0(\.0*)?$/.test(param));
  });

const notConfigured = () =>
  Effect.succeed(HttpServerResponse.text("Warp is not configured", { status: 503 }));

const hostPageHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const warp = yield* WarpHost.WarpHost;
  const html = yield* warp.hostPage;
  return HttpServerResponse.text(html, {
    contentType: "text/html; charset=utf-8",
    headers: {
      "content-security-policy": "frame-ancestors 'self'",
      // A site that opened the page in a popup could otherwise change its #pty_url= hash
      "cross-origin-opener-policy": "same-origin",
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    },
  });
}).pipe(Effect.catchTags({ WarpNotConfiguredError: notConfigured }));

const decodePath = (encoded: string) => {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
};

const bundleHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url) || !url.value.pathname.startsWith(BUNDLE_ROUTE_PREFIX)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const relativePath = decodePath(url.value.pathname.slice(BUNDLE_ROUTE_PREFIX.length));
  if (relativePath === undefined) return HttpServerResponse.text("Not Found", { status: 404 });
  const warp = yield* WarpHost.WarpHost;
  const file = yield* warp.bundleFile(
    relativePath,
    acceptsBrotli(request.headers["accept-encoding"]),
  );
  if (file === undefined) return HttpServerResponse.text("Not Found", { status: 404 });
  // Compression middleware leaves responses that already carry a Content-Encoding alone.
  const headers: Record<string, string> = { "cache-control": "no-cache", vary: "Accept-Encoding" };
  if (file.decodedLength !== undefined) {
    headers["content-encoding"] = "br";
    headers["x-decoded-length"] = file.decodedLength;
  } else if (file.contentType === "application/wasm") {
    // The middleware would spend about a minute compressing a 50 MB wasm on every load
    headers["cache-control"] = "no-cache, no-transform";
  }
  const response = yield* HttpServerResponse.file(file.path, {
    contentType: file.contentType,
    headers,
  });
  const etag = response.headers["etag"];
  const ifNoneMatch = request.headers["if-none-match"];
  const unchanged =
    etag !== undefined &&
    ifNoneMatch !== undefined &&
    ifNoneMatch
      .split(",")
      .some((candidate) => candidate.trim().replace(/^W\//, "") === etag.replace(/^W\//, ""));
  return unchanged
    ? HttpServerResponse.empty({ status: 304, headers: { ...headers, etag } })
    : response;
}).pipe(
  Effect.catchTags({
    WarpNotConfiguredError: notConfigured,
    PlatformError: () => Effect.succeed(HttpServerResponse.text("Not Found", { status: 404 })),
  }),
);

type Transport = {
  readonly writableLength: number;
  once(event: "drain", listener: () => void): unknown;
  off(event: "drain", listener: () => void): unknown;
};

/**
 * Pulls from the daemon only while the browser socket holds under 1 MiB, so a slow browser backs
 * up the daemon's socket and the daemon pauses the shell
 */
export const pumpWithBackpressure =
  /* Runs once per frame batch for the socket's life; the request span covers it. */
  Effect.fnUntraced(function* (
    pull: Socket.Reader["pull"],
    write: Socket.Writer["writeAll"],
    transport: Transport,
  ) {
    while (true) {
      yield* Effect.callback<void>((resume) => {
        if (transport.writableLength < BROWSER_BUFFER_LIMIT) return resume(Effect.void);
        const onDrain = () => resume(Effect.void);
        transport.once("drain", onDrain);
        return Effect.sync(() => transport.off("drain", onDrain));
      });
      yield* write(yield* pull);
    }
  });

const pumpFrames =
  /* Runs once per frame batch for the socket's life; the request span covers it. */
  Effect.fnUntraced(function* (pull: Socket.Reader["pull"], write: Socket.Writer["writeAll"]) {
    while (true) yield* write(yield* pull);
  });

const isSendableCloseCode = (code: number) =>
  (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
  (code >= 3000 && code <= 4999);

// The daemon closes with 1000 (shell exited), 1011 (shell failed to start), 4000 (replaced) and
// 4404 (unknown session).
const forwardClose = (writer: Socket.Writer) => (error: Socket.SocketError) =>
  error.reason._tag === "SocketCloseError"
    ? writer
        .write(
          new Socket.CloseEvent(
            isSendableCloseCode(error.reason.code) ? error.reason.code : 1011,
            error.reason.closeReason,
          ),
        )
        .pipe(Effect.ignore)
    : Effect.void;

// Opens a socket to the daemon and waits for it to answer, or None if it refused. Untraced: it's
// one step of the PTY or lease request, whose span covers it
const openDaemonSocket = Effect.fnUntraced(function* (url: URL) {
  const upstream = yield* Socket.makeWebSocket(url.href, {
    openTimeout: "10 seconds",
  }).pipe(Effect.provide(upstreamWebSocketConstructor));
  const reader = yield* upstream.reader.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Warp PTY host refused a connection", {
        reason: error.reason._tag,
        detail: error.message,
      }),
    ),
    Effect.option,
  );
  return Option.isNone(reader)
    ? Option.none()
    : Option.some({ reader: reader.value, writer: yield* upstream.writer });
});

const unreachable = () => HttpServerResponse.text("Warp PTY host is unreachable", { status: 502 });

const proxyErrors = {
  WarpNotConfiguredError: notConfigured,
  WarpHostStartError: (error: WarpHost.WarpHostStartError) =>
    Effect.logWarning("Warp PTY host did not start", { cause: error.cause }).pipe(
      Effect.as(HttpServerResponse.text("Warp PTY host did not start", { status: 502 })),
    ),
  // The browser left before its socket was accepted.
  SocketError: () => Effect.succeed(HttpServerResponse.empty()),
};

// Request middleware owns tracing, including long-lived WebSocket sessions.
const ptyHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.upgrade?.toLowerCase() !== "websocket") {
    return HttpServerResponse.text("Upgrade Required", { status: 426 });
  }
  const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const url = requestUrl(request);
  if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
  const warp = yield* WarpHost.WarpHost;
  const sessions = yield* SessionStore.SessionStore;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const host = yield* warp.ensure;
      const upstreamUrl = new URL(host.ptyBaseUrl);
      for (const [name, value] of url.value.searchParams) {
        if (!STRIPPED_PTY_PARAMS.has(name)) upstreamUrl.searchParams.append(name, value);
      }
      // Warp never retries a pane whose first connection fails, so the daemon must answer
      // before the browser's socket is accepted.
      const upstream = yield* openDaemonSocket(upstreamUrl);
      if (Option.isNone(upstream)) return unreachable();
      const { reader: upstreamReader, writer: upstreamWriter } = upstream.value;
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      // ws's deflate queue and Node's thread pool are shared with T3's own sockets, and frames
      // waiting for zlib don't count in writableLength, which the pull rule reads.
      delete incoming.headers["sec-websocket-extensions"];
      const transport = incoming.socket;
      const client = yield* request.upgrade;
      const clientReader = yield* client.reader;
      const clientWriter = yield* client.writer;
      yield* Effect.raceFirst(
        Effect.raceFirst(
          pumpWithBackpressure(upstreamReader.pull, clientWriter.writeAll, transport).pipe(
            Effect.catch(forwardClose(clientWriter)),
          ),
          pumpFrames(clientReader.pull, upstreamWriter.writeAll).pipe(
            Effect.catch(forwardClose(upstreamWriter)),
          ),
        ),
        sessions
          .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
          .pipe(Effect.ignore),
      );
      return HttpServerResponse.empty();
    }),
  ).pipe(Effect.catchTags(proxyErrors));
});

const LEASE_PING_MS = 30_000;
const LEASE_SILENCE_MS = 60_000;
// An empty ping, unmasked like every frame a server sends
const PING_FRAME = Uint8Array.of(0x89, 0x00);

type LeaseEvent = "data" | "end" | "close" | "error";
export type LeaseTransport = {
  readonly writableEnded: boolean;
  readonly destroyed: boolean;
  write(chunk: Uint8Array): unknown;
  listenerCount(event: "data"): number;
  on(event: LeaseEvent, listener: () => void): unknown;
  off(event: LeaseEvent, listener: () => void): unknown;
};

/**
 * Pings the browser every 30 s and returns after 60 s without a byte from it, so a client gone
 * without closing loses its lease. Frozen tabs answer pings in the network stack. Once closing
 * starts it never writes or returns, so the close in progress ends the race
 */
export const leaseHeartbeat = Effect.fnUntraced(function* (
  transport: LeaseTransport,
  isClosing: () => boolean,
) {
  const clock = yield* Clock.Clock;
  let heardAt = clock.currentTimeMillisUnsafe();
  let ended = false;
  const onData = () => {
    heardAt = clock.currentTimeMillisUnsafe();
  };
  const onEnd = () => {
    ended = true;
  };
  transport.on("data", onData);
  for (const event of ["end", "close", "error"] as const) transport.on(event, onEnd);
  // ws drops its own data listener as soon as the browser's close frame arrives, before it sends
  // its answer (receiverOnConclude), so fewer listeners than now means ws is closing
  const listening = transport.listenerCount("data");
  const stopped = () =>
    ended ||
    isClosing() ||
    transport.writableEnded ||
    transport.destroyed ||
    transport.listenerCount("data") < listening;
  let pingAt = heardAt + LEASE_PING_MS;
  yield* Effect.gen(function* () {
    while (true) {
      if (stopped()) return yield* Effect.never;
      const now = clock.currentTimeMillisUnsafe();
      if (now - heardAt >= LEASE_SILENCE_MS) return;
      if (now >= pingAt) {
        // Effect's Socket has no ping, so the frame goes straight onto the TCP socket. ws writes
        // each of its frames in one synchronous corked call, so a 2-byte frame between two of
        // them can't split one
        transport.write(PING_FRAME);
        pingAt = now + LEASE_PING_MS;
      }
      yield* Effect.sleep(Math.min(pingAt, heardAt + LEASE_SILENCE_MS) - now);
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        transport.off("data", onData);
        for (const event of ["end", "close", "error"] as const) transport.off(event, onEnd);
      }),
    ),
  );
});

// The page's lease: its saved panes' shells stay while it's
// open. Closed when a new daemon starts, so the page reconnects and sends its list there, and
// when the browser goes silent (leaseHeartbeat)
const leaseHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.upgrade?.toLowerCase() !== "websocket") {
    return HttpServerResponse.text("Upgrade Required", { status: 426 });
  }
  const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const warp = yield* WarpHost.WarpHost;
  const sessions = yield* SessionStore.SessionStore;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const host = yield* warp.ensure;
      const upstreamUrl = new URL(host.ptyBaseUrl);
      upstreamUrl.pathname = "/lease";
      const upstream = yield* openDaemonSocket(upstreamUrl);
      if (Option.isNone(upstream)) return unreachable();
      const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
      const client = yield* request.upgrade;
      const clientReader = yield* client.reader;
      const clientWriter = yield* client.writer;
      // Set before any close frame goes to the browser, so no ping follows it
      let closing = false;
      const stopPings = Effect.sync(() => {
        closing = true;
      });
      yield* Effect.raceAllFirst([
        pumpFrames(clientReader.pull, upstream.value.writer.writeAll).pipe(
          Effect.catch((error) =>
            stopPings.pipe(Effect.andThen(forwardClose(upstream.value.writer)(error))),
          ),
        ),
        pumpFrames(upstream.value.reader.pull, clientWriter.writeAll).pipe(
          Effect.catch((error) =>
            stopPings.pipe(Effect.andThen(forwardClose(clientWriter)(error))),
          ),
        ),
        sessions
          .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
          .pipe(Effect.ignore, Effect.andThen(stopPings)),
        warp
          .awaitReplaced(host)
          .pipe(
            Effect.andThen(stopPings),
            Effect.andThen(
              clientWriter.write(new Socket.CloseEvent(1012, "Warp PTY host restarted")),
            ),
            Effect.ignore,
          ),
        leaseHeartbeat(transport, () => closing),
      ]);
      // The scope's close frame follows
      yield* stopPings;
      return HttpServerResponse.empty();
    }),
  ).pipe(Effect.catchTags(proxyErrors));
});

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const warp = yield* WarpHost.WarpHost;
    const provide = Effect.provideService(WarpHost.WarpHost, warp);
    yield* router.add("GET", `${WARP_ROUTE_PREFIX}/`, provide(hostPageHandler));
    yield* router.add("GET", `${BUNDLE_ROUTE_PREFIX}*`, provide(bundleHandler));
    yield* router.add("GET", `${WARP_ROUTE_PREFIX}/pty`, provide(ptyHandler));
    yield* router.add("GET", `${WARP_ROUTE_PREFIX}/lease`, provide(leaseHandler));
  }),
);
