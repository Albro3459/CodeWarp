import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  type AuthCreatePairingCredentialInput,
} from "@t3tools/contracts/auth";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as WarpBlocks from "./WarpBlocks.ts";
import * as WarpBlocksHttp from "./WarpBlocksHttp.ts";
import * as WarpDraftsHttp from "./WarpDraftsHttp.ts";
import * as WarpFiles from "./WarpFiles.ts";
import * as Files from "../files/Files.ts";
import * as WarpSshHttp from "./WarpSshHttp.ts";
import * as WarpFilesHttp from "./WarpFilesHttp.ts";
import * as WarpHost from "./WarpHost.ts";
import * as WarpHttp from "./WarpHttp.ts";
import * as WarpLayout from "./WarpLayout.ts";
import * as WarpLayoutHttp from "./WarpLayoutHttp.ts";
import * as WarpSettings from "./WarpSettings.ts";
import * as WarpSettingsHttp from "./WarpSettingsHttp.ts";

const HOST = "code.example.com";
const PANE = "0123456789abcdef0123456789abcdef";
const DRAFT = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const WEBSOCKET = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
};

const ROUTES: ReadonlyArray<readonly [string, string, RequestInit]> = [
  ["SSH resolve paths", "/api/warp/ssh/resolve-paths", { method: "POST", body: "{}" }],
  ["host page", "/api/warp/", {}],
  ["bundle", "/api/warp/bundle/assets/client/wasm/warp.js", {}],
  ["layout list", "/api/warp/layout/", {}],
  ["layout", "/api/warp/layout/tab-aaaa", {}],
  ["layout save", "/api/warp/layout/tab-aaaa", { method: "PUT", body: "{}" }],
  ["layout restore", "/api/warp/layout/tab-aaaa/restore", { method: "POST", body: "" }],
  ["blocks", `/api/warp/blocks?panes=${PANE}`, {}],
  ["block save", `/api/warp/blocks/${PANE}`, { method: "POST", body: "{}" }],
  [
    "draft close",
    `/api/warp/drafts/${DRAFT}/close`,
    { method: "POST", body: '{"page":"0123456789abcdef"}' },
  ],
  [
    "resolve paths",
    "/api/warp/resolve-paths",
    { method: "POST", body: '{"cwd":"/","candidates":["a"]}' },
  ],
  [
    "settings file",
    "/api/warp/settings/file",
    {
      method: "PUT",
      body: '{"name":"settings.toml","path":"/x","expected":"","contents":""}',
    },
  ],
  ["PTY socket", "/api/warp/pty?shell=zsh", { headers: WEBSOCKET }],
  ["lease socket", "/api/warp/lease", { headers: WEBSOCKET }],
  ["settings socket", "/api/warp/settings", { headers: WEBSOCKET }],
];

// Same-site pages: a sibling subdomain, another port, and an opaque origin
const FOREIGN_ORIGINS = ["https://wg.us-east-1.example.com", `https://${HOST}:8443`, "null"];

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-origin-test-" })),
);

// Every Warp route with the real auth. The Warp services are empty, so a request that got past
// auth would fail with 500 instead of a 401 or 403
const webHandler = Effect.gen(function* () {
  const context = yield* Effect.context<
    EnvironmentAuth.EnvironmentAuth | SessionStore.SessionStore
  >();
  return yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        Layer.mergeAll(
          WarpHttp.layer,
          WarpLayoutHttp.layer,
          WarpBlocksHttp.layer,
          WarpDraftsHttp.layer,
          WarpFilesHttp.layer,
          WarpSshHttp.layer,
          WarpSettingsHttp.layer,
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(WarpHost.WarpHost, {} as WarpHost.WarpHost["Service"]),
              Layer.succeed(WarpLayout.WarpLayout, {} as WarpLayout.WarpLayout["Service"]),
              Layer.succeed(WarpBlocks.WarpBlocks, {} as WarpBlocks.WarpBlocks["Service"]),
              Layer.succeed(WarpFiles.WarpFiles, {} as WarpFiles.WarpFiles["Service"]),
              Layer.succeed(Files.Files, {} as Files.Files["Service"]),
              Layer.succeed(WarpSettings.WarpSettings, {} as WarpSettings.WarpSettings["Service"]),
              Layer.succeed(
                ProjectionStore.ProjectionStoreV2,
                {} as ProjectionStore.ProjectionStoreV2["Service"],
              ),
              Layer.succeedContext(context),
              NodeHttpPlatform.layer,
              NodeServices.layer,
            ),
          ),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  ).pipe(
    Effect.map(
      ({ handler }) =>
        (path: string, init: RequestInit, headers: Record<string, string>) =>
          Effect.promise(() =>
            handler(
              new Request(`http://${HOST}${path}`, {
                ...init,
                headers: { ...init.headers, host: HOST, "x-forwarded-proto": "https", ...headers },
              }),
            ),
          ),
    ),
  );
});

const sessionCookie = (input?: AuthCreatePairingCredentialInput) =>
  Effect.gen(function* () {
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const pairing = yield* serverAuth.issuePairingCredential(input);
    const exchanged = yield* serverAuth.createBrowserSession(pairing.credential, {
      deviceType: "desktop",
      os: "macOS",
      browser: "Chrome",
      ipAddress: "192.168.1.23",
    });
    return `${sessions.cookieName}=${exchanged.sessionToken}`;
  });

it.layer(
  layerEnvironmentAuth.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  ),
)("Warp routes and the session cookie", (it) => {
  it.effect("refuse the cookie from another origin on every route and socket", () =>
    Effect.gen(function* () {
      const request = yield* webHandler;
      const operator = yield* sessionCookie();
      const reader = yield* sessionCookie({ scopes: [AuthOrchestrationReadScope] });
      for (const [name, path, init] of ROUTES) {
        // The app's own origin gets past the cookie check to the scope check
        const own = yield* request(path, init, { cookie: reader, origin: `https://${HOST}` });
        expect(own.status, name).toBe(403);
        // And the operator cookie works there, so the 401s below come from the origin
        const operatorOwn = yield* request(path, init, {
          cookie: operator,
          origin: `https://${HOST}`,
        });
        expect([401, 403], name).not.toContain(operatorOwn.status);
        for (const origin of FOREIGN_ORIGINS) {
          const response = yield* request(path, init, {
            cookie: operator,
            origin,
            "sec-fetch-site": "same-site",
          });
          expect(response.status, `${name} from ${origin}`).toBe(401);
        }
      }
    }),
  );
});
