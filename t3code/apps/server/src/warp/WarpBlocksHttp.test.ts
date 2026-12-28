import { expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as WarpBlocks from "./WarpBlocks.ts";
import * as WarpBlocksHttp from "./WarpBlocksHttp.ts";
import * as WarpHost from "./WarpHost.ts";
import * as WarpHttp from "./WarpHttp.ts";

const MAX_BLOCK_BYTES = 8 * 1024 * 1024;
const PANE_A = "0123456789abcdef0123456789abcdef";
const PANE_B = "fedcba9876543210fedcba9876543210";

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

const webHandler = (
  blocks: WarpBlocks.WarpBlocks["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        // With the other Warp routes, which share the router's /api/warp prefix
        Layer.mergeAll(WarpBlocksHttp.layer, WarpHttp.layer).pipe(
          Layer.provideMerge(Layer.succeed(WarpBlocks.WarpBlocks, blocks)),
          Layer.provideMerge(
            Layer.succeed(WarpHost.WarpHost, {
              hostPage: Effect.succeed("<p>"),
              bundleFile: () => Effect.die("bundleFile must not run"),
              ensure: Effect.die("ensure must not run"),
              awaitReplaced: () => Effect.die("awaitReplaced must not run"),
              closeThread: () => Effect.die("closeThread must not run"),
            }),
          ),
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
        (path: string, init?: RequestInit) =>
          Effect.promise(() => handler(new Request(`http://t3.test${path}`, init))),
    ),
  );

const untouchedBlocks = WarpBlocks.WarpBlocks.of({
  get: () => Effect.die("get must not run"),
  add: () => Effect.die("add must not run"),
  remove: () => Effect.die("remove must not run"),
  copy: () => Effect.die("copy must not run"),
});

const makeBlocks = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-blocks-http-" });
  const stateDir = path.join(root, "state");
  const blocks = yield* WarpBlocks.make.pipe(
    Effect.provideService(ServerConfig.ServerConfig, { ...config, stateDir }),
  );
  return { root, blocks };
});

const post = (body: string) => ({ method: "POST", body });

it.effect("requires terminal:operate for every blocks route", () =>
  Effect.gen(function* () {
    const anonymous = yield* webHandler(
      untouchedBlocks,
      [],
      new EnvironmentAuth.ServerAuthMissingCredentialError({}),
    );
    const viewer = yield* webHandler(untouchedBlocks, [AuthOrchestrationOperateScope]);
    for (const [path, init] of [
      [`/api/warp/blocks?panes=${PANE_A}`, {}],
      [`/api/warp/blocks/${PANE_A}`, post("{}")],
      ["/api/warp/blocks/..%2Fescape", post("{}")],
    ] as const) {
      expect((yield* anonymous(path, init)).status).toBe(401);
      expect((yield* viewer(path, init)).status).toBe(403);
    }
  }),
);

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-blocks-http-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("Warp blocks routes", (it) => {
  it.effect("saves blocks and serves several panes' blocks at once", () =>
    Effect.gen(function* () {
      const { blocks } = yield* makeBlocks;
      const request = yield* webHandler(blocks, [AuthTerminalOperateScope]);

      expect((yield* request(`/api/warp/blocks/${PANE_A}`, post('{"n":1}'))).status).toBe(204);
      expect((yield* request(`/api/warp/blocks/${PANE_A}`, post('{"n":2}'))).status).toBe(204);
      expect((yield* request(`/api/warp/blocks/${PANE_B}`, post('{"n":3}'))).status).toBe(204);

      const saved = yield* request(`/api/warp/blocks?panes=${PANE_B},${PANE_A},${"0".repeat(32)}`);
      expect(saved.status).toBe(200);
      expect(saved.headers.get("content-type")).toBe("application/json");
      expect(saved.headers.get("cache-control")).toBe("no-store");
      expect(saved.headers.get("x-content-type-options")).toBe("nosniff");
      expect(yield* Effect.promise(() => saved.json())).toEqual({
        [PANE_A]: [{ n: 1 }, { n: 2 }],
        [PANE_B]: [{ n: 3 }],
      });
    }),
  );

  it.effect("refuses blocks over 8 MiB, bad JSON, bad pane ids and too many panes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, blocks } = yield* makeBlocks;
      const request = yield* webHandler(blocks, [AuthTerminalOperateScope]);
      const url = `/api/warp/blocks/${PANE_A}`;
      const largest = `"${"a".repeat(MAX_BLOCK_BYTES - 2)}"`;
      const chunked = (text: string) => ({
        method: "POST",
        duplex: "half" as const,
        body: new Blob([text]).stream(),
      });

      expect((yield* request(url, post(`${largest} `))).status).toBe(413);
      expect((yield* request(url, chunked(`${largest} `))).status).toBe(413);
      expect((yield* request(url, post("{"))).status).toBe(400);
      expect((yield* request(url, post(""))).status).toBe(400);
      for (const paneId of [
        "..%2F..%2Fescape",
        `${PANE_A}%2F..%2Fx`,
        `${PANE_A}%00`,
        PANE_A.toUpperCase(),
        PANE_A.slice(1),
        `${PANE_A}/x`,
      ]) {
        expect((yield* request(`/api/warp/blocks/${paneId}`, post("{}"))).status).toBe(400);
        expect((yield* request(`/api/warp/blocks?panes=${PANE_B},${paneId}`)).status).toBe(400);
      }
      expect((yield* request("/api/warp/blocks")).status).toBe(400);
      expect((yield* request(`/api/warp/blocks?panes=${PANE_A},`)).status).toBe(400);
      const panes = Array.from({ length: 101 }, () => PANE_A).join(",");
      expect((yield* request(`/api/warp/blocks?panes=${panes}`)).status).toBe(400);
      expect(yield* fs.readDirectory(root)).toEqual([]);

      expect((yield* request(url, chunked(largest))).status).toBe(204);
      const saved = yield* request(`/api/warp/blocks?panes=${PANE_A}`);
      expect((yield* Effect.promise(() => saved.text())).length).toBe(
        MAX_BLOCK_BYTES + PANE_A.length + 7,
      );
    }),
  );
});
