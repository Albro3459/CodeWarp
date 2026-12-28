import { expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as WarpBlocks from "./WarpBlocks.ts";
import * as WarpDraftsHttp from "./WarpDraftsHttp.ts";
import * as WarpHost from "./WarpHost.ts";
import * as WarpHttp from "./WarpHttp.ts";

const PANE_A = "0123456789abcdef0123456789abcdef";
const PANE_B = "fedcba9876543210fedcba9876543210";
const PAGE = "0123456789abcdef";
const DRAFT = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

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

// A daemon whose /control gets each message and answers with the panes it closed, or closes the
// socket without an answer, as a build that refuses the message does
const fakeDaemon = (answer: ReadonlyArray<string> | "refuse") =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const server = new NodeWS.WebSocketServer({ port: 0, host: "127.0.0.1" });
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const received: Array<string> = [];
      server.on("connection", (socket) => {
        socket.on("message", (data) => {
          received.push(data.toString());
          if (answer === "refuse") socket.close(1008, "unknown message");
          else socket.send(JSON.stringify({ closed: answer }));
        });
      });
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      return { server, received, ptyBaseUrl: `ws://127.0.0.1:${port}/create?token=secret` };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of server.clients) client.terminate();
            server.close(() => resolve());
          }),
      ),
  );

const untouchedProjections = {
  getThread: () => Effect.die("getThread must not run"),
} as unknown as ProjectionStore.ProjectionStoreV2["Service"];

// The draft route with the real Warp host and blocks store, holding blocks for PANE_A and PANE_B.
// `ptyBaseUrl` is the running daemon, if any
const setup = (options: {
  readonly getThread: ProjectionStore.ProjectionStoreV2["Service"]["getThread"];
  readonly ptyBaseUrl: string | null;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-drafts-" });
    const bundleDir = path.join(root, "bundle");
    const panelwarpDir = path.join(root, "panelwarp");
    yield* fs.makeDirectory(bundleDir);
    yield* fs.makeDirectory(panelwarpDir);
    const host = yield* WarpHost.make(
      () => Promise.reject(new Error("no daemon may start")),
      () =>
        Promise.resolve(options.ptyBaseUrl === null ? null : { ptyBaseUrl: options.ptyBaseUrl }),
    ).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          T3CODE_WARP_BUNDLE_DIR: bundleDir,
          T3CODE_PANELWARP_DIR: panelwarpDir,
        }),
      ),
    );
    const config = yield* ServerConfig.ServerConfig;
    const blocks = yield* WarpBlocks.make.pipe(
      Effect.provideService(ServerConfig.ServerConfig, {
        ...config,
        stateDir: path.join(root, "state"),
      }),
    );
    yield* blocks.add(PANE_A, '{"n":"a"}');
    yield* blocks.add(PANE_B, '{"n":"b"}');
    const stored = blocks
      .get([PANE_A, PANE_B])
      .pipe(Effect.map((json) => Object.keys(JSON.parse(json) as object)));
    const request = yield* webHandler(
      { getThread: options.getThread } as ProjectionStore.ProjectionStoreV2["Service"],
      host,
      blocks,
      [AuthTerminalOperateScope],
    );
    return { request, stored };
  });

const webHandler = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  host: WarpHost.WarpHost["Service"],
  blocks: WarpBlocks.WarpBlocks["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        // With the other Warp routes, which share the router's /api/warp prefix
        Layer.mergeAll(WarpDraftsHttp.layer, WarpHttp.layer).pipe(
          Layer.provideMerge(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
          Layer.provideMerge(Layer.succeed(WarpHost.WarpHost, host)),
          Layer.provideMerge(Layer.succeed(WarpBlocks.WarpBlocks, blocks)),
          Layer.provideMerge(
            Layer.succeed(SessionStore.SessionStore, {} as SessionStore.SessionStore["Service"]),
          ),
          Layer.provideMerge(layerAuth(scopes, authError)),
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
        (path: string, body: string) =>
          Effect.promise(() =>
            handler(new Request(`http://t3.test${path}`, { method: "POST", body })),
          ),
    ),
  );

const closePath = (threadId: string) => `/api/warp/drafts/${encodeURIComponent(threadId)}/close`;
const pageBody = JSON.stringify({ page: PAGE });
const notFound = (threadId: ThreadId) =>
  Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }));

it.effect("requires terminal:operate", () =>
  Effect.gen(function* () {
    const untouchedHost = {
      closeThread: () => Effect.die("closeThread must not run"),
    } as unknown as WarpHost.WarpHost["Service"];
    const untouchedBlocks = WarpBlocks.WarpBlocks.of({
      get: () => Effect.die("get must not run"),
      add: () => Effect.die("add must not run"),
      remove: () => Effect.die("remove must not run"),
      copy: () => Effect.die("copy must not run"),
    });
    const anonymous = yield* webHandler(
      untouchedProjections,
      untouchedHost,
      untouchedBlocks,
      [],
      new EnvironmentAuth.ServerAuthMissingCredentialError({}),
    );
    const viewer = yield* webHandler(untouchedProjections, untouchedHost, untouchedBlocks, [
      AuthOrchestrationOperateScope,
    ]);
    expect((yield* anonymous(closePath(DRAFT), pageBody)).status).toBe(401);
    expect((yield* viewer(closePath(DRAFT), pageBody)).status).toBe(403);
  }),
);

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-drafts-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("Warp draft route", (it) => {
  it.effect("closes this page's shells of a thread T3 doesn't know and drops their blocks", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon([PANE_A]);
      const asked: Array<string> = [];
      const { request, stored } = yield* setup({
        getThread: (threadId) => {
          asked.push(threadId);
          return notFound(threadId);
        },
        ptyBaseUrl: daemon.ptyBaseUrl,
      });

      expect((yield* request(closePath(DRAFT), pageBody)).status).toBe(204);
      expect(asked).toEqual([DRAFT]);
      expect(daemon.received).toEqual([
        JSON.stringify({ closeThread: { thread: DRAFT, page: PAGE } }),
      ]);
      expect(yield* stored).toEqual([PANE_B]);
    }),
  );

  it.effect("closes nothing for a thread T3 knows, and succeeds with no daemon running", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon([PANE_A]);
      const known = yield* setup({
        // A draft that was sent: archive and delete close its shells
        getThread: () => Effect.succeed({} as never),
        ptyBaseUrl: daemon.ptyBaseUrl,
      });
      expect((yield* known.request(closePath(DRAFT), pageBody)).status).toBe(204);
      expect(daemon.received).toEqual([]);
      expect(yield* known.stored).toEqual([PANE_A, PANE_B]);

      const noDaemon = yield* setup({ getThread: notFound, ptyBaseUrl: null });
      expect((yield* noDaemon.request(closePath(DRAFT), pageBody)).status).toBe(204);
      expect(yield* noDaemon.stored).toEqual([PANE_A, PANE_B]);
    }),
  );

  it.effect("refuses a bad thread id or page before reading the thread", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon([PANE_A]);
      const { request, stored } = yield* setup({
        getThread: () => Effect.die("getThread must not run"),
        ptyBaseUrl: daemon.ptyBaseUrl,
      });
      for (const path of [
        "/api/warp/drafts/%20/close",
        "/api/warp/drafts//close",
        // The router doesn't decode past `;`, so this malformed escape reaches the route
        "/api/warp/drafts/x;%C0%AF/close",
        `/api/warp/drafts/${DRAFT}/x/close`,
        `/api/warp/drafts/${DRAFT}`,
        `/api/warp/drafts/${DRAFT}/close/x`,
      ]) {
        expect([path, (yield* request(path, pageBody)).status]).toEqual([path, 400]);
      }
      for (const body of [
        "",
        "{",
        "{}",
        JSON.stringify({ page: 12345678 }),
        JSON.stringify({ page: "short" }),
        JSON.stringify({ page: PAGE.toUpperCase() }),
        JSON.stringify({ page: `${PAGE}/..` }),
        JSON.stringify({ page: "a".repeat(65) }),
        JSON.stringify({ page: PAGE, padding: "a".repeat(1024) }),
      ]) {
        expect((yield* request(closePath(DRAFT), body)).status).toBe(400);
      }
      expect(daemon.received).toEqual([]);
      expect(yield* stored).toEqual([PANE_A, PANE_B]);
    }),
  );

  it.effect(
    "answers 5xx when the thread can't be read or the close fails, so the page retries",
    () =>
      Effect.gen(function* () {
        const daemon = yield* fakeDaemon([PANE_A]);
        const unreadable = yield* setup({
          getThread: (threadId) =>
            Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId })),
          ptyBaseUrl: daemon.ptyBaseUrl,
        });
        expect((yield* unreadable.request(closePath(DRAFT), pageBody)).status).toBe(503);
        expect(daemon.received).toEqual([]);
        expect(yield* unreadable.stored).toEqual([PANE_A, PANE_B]);

        // A daemon from step 6, which refuses `page`
        const refusing = yield* fakeDaemon("refuse");
        const failed = yield* setup({ getThread: notFound, ptyBaseUrl: refusing.ptyBaseUrl });
        expect((yield* failed.request(closePath(DRAFT), pageBody)).status).toBe(503);
        expect(refusing.received).toHaveLength(1);
        expect(yield* failed.stored).toEqual([PANE_A, PANE_B]);
      }),
  );
});
