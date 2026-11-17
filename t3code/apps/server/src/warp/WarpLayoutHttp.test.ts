import { expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as WarpHost from "./WarpHost.ts";
import * as WarpHttp from "./WarpHttp.ts";
import * as WarpLayout from "./WarpLayout.ts";
import * as WarpLayoutHttp from "./WarpLayoutHttp.ts";

const MAX_LAYOUT_BYTES = 4 * 1024 * 1024;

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
  layouts: WarpLayout.WarpLayout["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        // With the other Warp routes, which share the router's /api/warp prefix
        Layer.mergeAll(WarpLayoutHttp.layer, WarpHttp.layer).pipe(
          Layer.provideMerge(Layer.succeed(WarpLayout.WarpLayout, layouts)),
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

const untouchedLayouts = WarpLayout.WarpLayout.of({
  get: () => Effect.die("get must not run"),
  put: () => Effect.die("put must not run"),
  list: Effect.die("list must not run"),
});

const makeLayouts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-layout-http-" });
  const stateDir = path.join(root, "state");
  const layouts = yield* WarpLayout.make.pipe(
    Effect.provideService(ServerConfig.ServerConfig, { ...config, stateDir }),
  );
  return { root, layoutsDir: path.join(stateDir, "warp", "layouts"), layouts };
});

const put = (body: string) => ({ method: "PUT", body });

it.effect("requires terminal:operate for every layout route", () =>
  Effect.gen(function* () {
    const anonymous = yield* webHandler(
      untouchedLayouts,
      [],
      new EnvironmentAuth.ServerAuthMissingCredentialError({}),
    );
    const viewer = yield* webHandler(untouchedLayouts, [AuthOrchestrationOperateScope]);
    for (const [path, init] of [
      ["/api/warp/layout/", {}],
      ["/api/warp/layout/", { method: "HEAD" }],
      ["/api/warp/layout/tab-aaaa", {}],
      ["/api/warp/layout/tab-aaaa", { method: "HEAD" }],
      ["/api/warp/layout/tab-aaaa", put("{}")],
      ["/api/warp/layout/..%2Fescape", put("{}")],
    ] as const) {
      expect((yield* anonymous(path, init)).status).toBe(401);
      expect((yield* viewer(path, init)).status).toBe(403);
    }
  }),
);

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-layout-http-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("Warp layout routes", (it) => {
  it.effect("saves, serves and lists a tab's layout", () =>
    Effect.gen(function* () {
      const { layouts } = yield* makeLayouts;
      const request = yield* webHandler(layouts, [AuthTerminalOperateScope]);
      const url = "/api/warp/layout/tab-aaaa";

      const missing = yield* request(url);
      expect(missing.status).toBe(404);
      expect(missing.headers.get("cache-control")).toBe("no-store");

      expect((yield* request(url, put('{"windows":[]}'))).status).toBe(204);
      const saved = yield* request(url);
      expect(saved.status).toBe(200);
      expect(saved.headers.get("content-type")).toBe("application/json");
      expect(saved.headers.get("cache-control")).toBe("no-store");
      expect(yield* Effect.promise(() => saved.text())).toBe('{"windows":[]}');

      const head = yield* request(url, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(yield* Effect.promise(() => head.text())).toBe("");

      const list = yield* request("/api/warp/layout/");
      expect(list.status).toBe(200);
      expect(list.headers.get("content-type")).toBe("application/json");
      expect(list.headers.get("cache-control")).toBe("no-store");
      const listed = (yield* Effect.promise(() => list.json())) as Array<{
        tabId: string;
        updatedAt: unknown;
      }>;
      expect(listed.map((layout) => layout.tabId)).toEqual(["tab-aaaa"]);
      expect(typeof listed[0]!.updatedAt).toBe("number");
    }),
  );

  it.effect("refuses bodies over 4 MiB or that are not JSON", () =>
    Effect.gen(function* () {
      const { layouts } = yield* makeLayouts;
      const request = yield* webHandler(layouts, [AuthTerminalOperateScope]);
      const url = "/api/warp/layout/tab-aaaa";
      const largest = `"${"a".repeat(MAX_LAYOUT_BYTES - 2)}"`;
      const chunked = (text: string) => ({
        method: "PUT",
        duplex: "half" as const,
        body: new Blob([text]).stream(),
      });

      expect((yield* request(url, put(`${largest} `))).status).toBe(413);
      expect((yield* request(url, chunked(`${largest} `))).status).toBe(413);
      expect((yield* request(url, put("{"))).status).toBe(400);
      expect((yield* request(url, put(""))).status).toBe(400);
      expect((yield* request(url)).status).toBe(404);

      expect((yield* request(url, chunked(largest))).status).toBe(204);
      const saved = yield* request(url);
      expect((yield* Effect.promise(() => saved.text())).length).toBe(MAX_LAYOUT_BYTES);
    }),
  );

  it.effect("answers 400 for tab ids that could leave the layouts folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, layoutsDir, layouts } = yield* makeLayouts;
      const request = yield* webHandler(layouts, [AuthTerminalOperateScope]);
      for (const tabId of [
        "..%2F..%2F..%2Fescape",
        "%2e%2e%2f%2e%2e%2fescape",
        "tab-aaaa%2F..%2F..%2Fescape",
        "tab-aaaa%00",
        "tab-aaaa%5C..%5Cescape",
        "tab\\aaaa",
        "tab-aaaa/bbbb",
        "x".repeat(65),
        "short",
        "tab-aaaa.json",
      ]) {
        expect((yield* request(`/api/warp/layout/${tabId}`, put("{}"))).status).toBe(400);
        expect((yield* request(`/api/warp/layout/${tabId}`)).status).toBe(400);
      }
      // URL parsing resolves these before routing, so they never reach the layout routes
      for (const path of [
        "/api/warp/layout/..",
        "/api/warp/layout/%2e%2e",
        "/api/warp/layout/../x",
      ]) {
        expect((yield* request(path, put("{}"))).status).toBe(404);
      }
      const hostPage = yield* request("/api/warp/layout/%2e%2e");
      expect(yield* Effect.promise(() => hostPage.text())).toBe("<p>");
      expect(yield* fs.exists(layoutsDir)).toBe(false);
      expect(yield* fs.readDirectory(root)).toEqual([]);
    }),
  );
});
