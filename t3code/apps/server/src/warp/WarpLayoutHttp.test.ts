import { expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- local loopback daemon fixture
import * as NodeHttp from "node:http";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as WarpBlocks from "./WarpBlocks.ts";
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
  ensure: WarpHost.WarpHost["Service"]["ensure"] = Effect.fail(
    new WarpHost.WarpNotConfiguredError(),
  ),
  copied: Array<ReadonlyArray<{ readonly fromPaneId: string; readonly toPaneId: string }>> = [],
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        // With the other Warp routes, which share the router's /api/warp prefix
        Layer.mergeAll(WarpLayoutHttp.layer, WarpHttp.layer).pipe(
          Layer.provideMerge(Layer.succeed(WarpLayout.WarpLayout, layouts)),
          Layer.provideMerge(
            Layer.succeed(WarpBlocks.WarpBlocks, {
              get: () => Effect.die("get must not run"),
              add: () => Effect.die("add must not run"),
              remove: () => Effect.die("remove must not run"),
              copy: (transfers) => Effect.sync(() => void copied.push(transfers)),
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(WarpHost.WarpHost, {
              hostPage: Effect.succeed("<p>"),
              bundleFile: () => Effect.die("bundleFile must not run"),
              ensure,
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
  restore: () => Effect.die("restore must not run"),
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
  return { root, stateDir, layoutsDir: path.join(stateDir, "warp", "layouts"), layouts };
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
      ["/api/warp/layout/tab-aaaa/restore", { method: "POST" }],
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
      expect(list.headers.get("x-content-type-options")).toBe("nosniff");
      const listed = (yield* Effect.promise(() => list.json())) as Array<{
        tabId: string;
        updatedAt: unknown;
      }>;
      expect(listed.map((layout) => layout.tabId)).toEqual(["tab-aaaa"]);
      expect(typeof listed[0]!.updatedAt).toBe("number");
    }),
  );

  it.effect("copies a validated layout and keeps it when daemon transfer fails", () =>
    Effect.gen(function* () {
      const { layouts } = yield* makeLayouts;
      const source =
        '{"windows":[{"activeTabIndex":0,"tabs":[{"root":{"terminal":{"uuid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","cwd":"/tmp"}}}]}]}';
      yield* layouts.put("tab-source", source);
      const blockCopies: Array<
        ReadonlyArray<{ readonly fromPaneId: string; readonly toPaneId: string }>
      > = [];
      const request = yield* webHandler(
        layouts,
        [AuthTerminalOperateScope],
        undefined,
        undefined,
        blockCopies,
      );
      const response = yield* request("/api/warp/layout/tab-source/restore", { method: "POST" });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const { tabId } = (yield* Effect.promise(() => response.json())) as { tabId: string };
      expect(tabId).toMatch(/^[a-z0-9_-]{8,64}$/);
      expect(tabId).not.toBe("tab-source");
      expect(yield* layouts.get("tab-source")).toBe(source);
      const copied = (yield* layouts.get(tabId))!;
      expect(copied).not.toContain("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      expect(copied).not.toContain("fromPaneId");
      expect(copied).not.toContain("toPaneId");
      expect(copied).toContain('"cwd":"/tmp"');
      // The new pane starts with the old one's blocks
      expect(blockCopies).toHaveLength(1);
      expect(blockCopies[0]!.map((pair) => pair.fromPaneId)).toEqual([
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ]);
      expect(copied).toContain(blockCopies[0]![0]!.toPaneId);
      const repeated = yield* request("/api/warp/layout/tab-source/restore", { method: "POST" });
      expect(yield* Effect.promise(() => repeated.json())).not.toEqual({ tabId });
    }),
  );

  it.effect(
    "writes the copy before one token-authenticated transfer and keeps it after a lost response",
    () =>
      Effect.gen(function* () {
        const { layouts } = yield* makeLayouts;
        const source =
          '{"windows":[{"activeTabIndex":0,"tabs":[{"root":{"terminal":{"uuid":"aa","cwd":null}}}]}]}';
        yield* layouts.put("tab-source", source);
        const calls: Array<{
          url: string | undefined;
          authorization: string | undefined;
          body: string;
        }> = [];
        let savedBeforeTransfer = false;
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeHttp.createServer((request, response) => {
              const chunks: Buffer[] = [];
              request.on("data", (chunk: Buffer) => chunks.push(chunk));
              request.on("end", () => {
                calls.push({
                  url: request.url,
                  authorization: request.headers.authorization,
                  body: Buffer.concat(chunks).toString(),
                });
                response.destroy();
              });
            }),
          ),
          (server) =>
            Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
        yield* Effect.promise(
          () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
        );
        const address = server.address();
        if (typeof address !== "object" || address === null)
          throw new Error("Missing fixture port");
        const ensure = Effect.gen(function* () {
          const saved = yield* layouts.list;
          savedBeforeTransfer = saved.length === 2 && (yield* layouts.get("tab-source")) === source;
          return { ptyBaseUrl: `ws://127.0.0.1:${address.port}/create?token=daemon-secret` };
        }).pipe(Effect.orDie);
        const request = yield* webHandler(layouts, [AuthTerminalOperateScope], undefined, ensure);
        const response = yield* request("/api/warp/layout/tab-source/restore", { method: "POST" });
        expect(response.status).toBe(200);
        const { tabId } = (yield* Effect.promise(() => response.json())) as { tabId: string };
        expect(savedBeforeTransfer).toBe(true);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.url).toBe("/transfer");
        expect(calls[0]!.authorization).toBe("Bearer daemon-secret");
        const { panes } = JSON.parse(calls[0]!.body) as { panes: WarpLayout.PaneTransfer[] };
        expect(panes).toHaveLength(1);
        expect(panes[0]!.fromPaneId).toBe("aa");
        expect((yield* layouts.get(tabId))!).toContain(panes[0]!.toPaneId);
        expect(yield* layouts.get("tab-source")).toBe(source);
      }),
  );

  it.effect("rejects invalid restores and never contacts the daemon before a successful save", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { layouts, layoutsDir, root, stateDir } = yield* makeLayouts;
      const ensure = Effect.die("transfer must not run");
      const request = yield* webHandler(layouts, [AuthTerminalOperateScope], undefined, ensure);
      expect(
        (yield* request("/api/warp/layout/tab-missing/restore", { method: "POST" })).status,
      ).toBe(404);
      expect((yield* request("/api/warp/transfer", { method: "POST" })).status).toBe(404);
      for (const tabId of ["short", "..%2Fescape", "tab-aaaa/extra", "x".repeat(65)]) {
        expect(
          (yield* request(`/api/warp/layout/${tabId}/restore`, { method: "POST" })).status,
        ).toBe(400);
      }
      expect(
        (yield* request("/api/warp/layout/tab-source/restore", { method: "POST", body: "{}" }))
          .status,
      ).toBe(400);
      expect(
        (yield* request("/api/warp/layout/tab-source/restore", {
          method: "POST",
          body: "x".repeat(MAX_LAYOUT_BYTES + 1),
        })).status,
      ).toBe(413);
      expect(
        (yield* request("/api/warp/layout/tab-source/restore", {
          method: "POST",
          body: new Blob(["x".repeat(MAX_LAYOUT_BYTES + 1)]).stream(),
          duplex: "half",
        } as RequestInit)).status,
      ).toBe(413);
      yield* layouts.put("tab-source", "{}");
      expect(
        (yield* request("/api/warp/layout/tab-source/restore", { method: "POST" })).status,
      ).toBe(400);
      expect(yield* fs.readDirectory(layoutsDir)).toEqual(["tab-source.json"]);
      const source =
        '{"windows":[{"activeTabIndex":0,"tabs":[{"root":{"terminal":{"uuid":"aa"}}}]}]}';
      yield* layouts.put("tab-source", source);
      const config = yield* ServerConfig.ServerConfig;
      const cannotSave = yield* WarpLayout.make.pipe(
        Effect.provideService(ServerConfig.ServerConfig, { ...config, stateDir }),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (_from, to) => fs.rename(path.join(root, "missing"), to),
        }),
      );
      const failedRequest = yield* webHandler(
        cannotSave,
        [AuthTerminalOperateScope],
        undefined,
        ensure,
      );
      expect(
        (yield* failedRequest("/api/warp/layout/tab-source/restore", { method: "POST" })).status,
      ).toBe(500);
      expect(yield* layouts.get("tab-source")).toBe(source);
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
