import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as WarpBlocks from "../warp/WarpBlocks.ts";
import * as WarpHost from "../warp/WarpHost.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";

const PANE_A = "0123456789abcdef0123456789abcdef";
const PANE_B = "fedcba9876543210fedcba9876543210";

// A daemon whose /control gets each message and answers with `answer`, or never
const fakeDaemon = (options: NodeWS.ServerOptions, answer?: ReadonlyArray<string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const server = new NodeWS.WebSocketServer({ port: 0, host: "127.0.0.1", ...options });
      const received: Array<{ url: string; message: string }> = [];
      const heard = Promise.withResolvers<void>();
      server.on("connection", (socket, request) => {
        socket.on("message", (data) => {
          received.push({ url: request.url ?? "", message: data.toString() });
          heard.resolve();
          if (answer) socket.send(JSON.stringify({ closed: answer }));
        });
      });
      return { server, received, heard: heard.promise };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of server.clients) client.terminate();
            server.close(() => resolve());
          }),
      ),
  ).pipe(
    Effect.tap(({ server }) =>
      server.address()
        ? Effect.void
        : Effect.promise(() => new Promise<void>((resolve) => server.once("listening", resolve))),
    ),
    Effect.map((daemon) => {
      const address = daemon.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      return { ...daemon, ptyBaseUrl: `ws://127.0.0.1:${port}/create?token=secret` };
    }),
  );

// Archive and delete's cleanup with the real Warp host and blocks store. `ptyBaseUrl` is the
// running daemon, if any. `closeTerminals` runs after T3's terminal close starts
const setup = (ptyBaseUrl: string | null, closeTerminals: Effect.Effect<void> = Effect.void) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cleanup-warp-" });
    const bundleDir = path.join(root, "bundle");
    const panelwarpDir = path.join(root, "panelwarp");
    yield* fs.makeDirectory(bundleDir);
    yield* fs.makeDirectory(panelwarpDir);
    const steps: Array<string> = [];
    let started = 0;
    const host = yield* WarpHost.make(
      () => {
        started++;
        return Promise.reject(new Error("no daemon may start"));
      },
      () => {
        steps.push("warp");
        return Promise.resolve(ptyBaseUrl === null ? null : { ptyBaseUrl });
      },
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
    const context = yield* Layer.build(
      ResourceCleanupService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(TerminalManager.TerminalManager)({
              close: () =>
                Effect.sync(() => void steps.push("terminals")).pipe(
                  Effect.andThen(closeTerminals),
                ),
            }),
            Layer.mock(DeviceService.DeviceService)({}),
            Layer.mock(PreviewManager.PreviewManager)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            Layer.succeed(WarpHost.WarpHost, host),
            Layer.succeed(WarpBlocks.WarpBlocks, blocks),
          ),
        ),
      ),
    );
    const cleanup = Context.get(context, ResourceCleanupService.ResourceCleanupService);
    yield* blocks.add(PANE_A, '{"n":"a"}');
    yield* blocks.add(PANE_B, '{"n":"b"}');
    const stored = blocks
      .get([PANE_A, PANE_B])
      .pipe(Effect.map((json) => Object.keys(JSON.parse(json) as object)));
    return { cleanup, steps, started: () => started, stored };
  });

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-cleanup-warp-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("ResourceCleanupService Warp step", (it) => {
  it.effect("closes a running daemon's thread after T3's terminals and drops its blocks", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon({}, [PANE_A]);
      const { cleanup, steps, started, stored } = yield* setup(daemon.ptyBaseUrl);
      yield* cleanup.cleanupTerminals("thread-1");

      expect(steps).toEqual(["terminals", "warp"]);
      expect(daemon.received).toEqual([
        { url: "/control?token=secret", message: '{"closeThread":{"thread":"thread-1"}}' },
      ]);
      expect(yield* stored).toEqual([PANE_B]);
      expect(started()).toBe(0);
    }),
  );

  it.effect("starts no daemon, and finds nothing in a build without /control", () =>
    Effect.gen(function* () {
      const none = yield* setup(null);
      yield* none.cleanup.cleanupTerminals("thread-1");
      expect(none.steps).toEqual(["terminals", "warp"]);
      expect(yield* none.stored).toEqual([PANE_A, PANE_B]);
      expect(none.started()).toBe(0);

      // A stage 1 daemon's ws server takes only /create, and answers 400 to /control
      const stage1 = yield* fakeDaemon({ path: "/create" }, [PANE_A]);
      const old = yield* setup(stage1.ptyBaseUrl);
      yield* old.cleanup.cleanupTerminals("thread-1");
      expect(stage1.received).toEqual([]);
      expect(yield* old.stored).toEqual([PANE_A, PANE_B]);
      expect(old.started()).toBe(0);
    }),
  );

  it.effect("gives up on a daemon that never answers after 10 s, and still succeeds", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon({});
      const { cleanup, stored } = yield* setup(daemon.ptyBaseUrl);
      const running = yield* Effect.forkChild(cleanup.cleanupTerminals("thread-1"));
      yield* Effect.promise(() => daemon.heard);
      yield* TestClock.adjust("9 seconds");
      expect(running.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(running);
      expect(yield* stored).toEqual([PANE_A, PANE_B]);
    }),
  );

  it.effect("skips the Warp step when shutdown interrupts T3's terminal close", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon({}, [PANE_A]);
      const closing = yield* Deferred.make<void>();
      const { cleanup, steps, stored } = yield* setup(
        daemon.ptyBaseUrl,
        Deferred.succeed(closing, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const running = yield* Effect.forkChild(cleanup.cleanupTerminals("thread-1"));
      yield* Deferred.await(closing);
      yield* Fiber.interrupt(running);
      expect(steps).toEqual(["terminals"]);
      expect(daemon.received).toEqual([]);
      expect(yield* stored).toEqual([PANE_A, PANE_B]);
    }),
  );

  it.effect("lets shutdown interrupt a Warp step that is waiting on the daemon", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon({});
      const { cleanup } = yield* setup(daemon.ptyBaseUrl);
      const running = yield* Effect.forkChild(cleanup.cleanupTerminals("thread-1"));
      yield* Effect.promise(() => daemon.heard);
      // Returns without the clock reaching the 10 s timeout
      const exit = yield* Fiber.interrupt(running).pipe(Effect.andThen(Fiber.await(running)));
      expect(Exit.hasInterrupts(exit)).toBe(true);
    }),
  );
});
