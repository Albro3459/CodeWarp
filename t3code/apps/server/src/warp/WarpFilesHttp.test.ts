import { expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as WarpFiles from "./WarpFiles.ts";
import * as WarpFilesHttp from "./WarpFilesHttp.ts";

const URL_PATH = "/api/warp/resolve-paths";
const MAX_BODY_BYTES = 5 * 1024 * 1024;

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
  files: Layer.Layer<WarpFiles.WarpFiles>,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        WarpFilesHttp.layer.pipe(
          Layer.provideMerge(files),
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
        (body: string) =>
          Effect.promise(() =>
            handler(new Request(`http://t3.test${URL_PATH}`, { method: "POST", body })),
          ),
    ),
  );

const untouchedFiles = Layer.succeed(WarpFiles.WarpFiles, {
  resolvePaths: () => Effect.die("resolvePaths must not run"),
});

const resolveBody = (cwd: string, candidates: ReadonlyArray<string>) =>
  JSON.stringify({ cwd, candidates });

it.effect("requires terminal:operate", () =>
  Effect.gen(function* () {
    const anonymous = yield* webHandler(
      untouchedFiles,
      [],
      new EnvironmentAuth.ServerAuthMissingCredentialError({}),
    );
    const viewer = yield* webHandler(untouchedFiles, [AuthOrchestrationOperateScope]);
    const body = resolveBody("/", ["a"]);
    expect((yield* anonymous(body)).status).toBe(401);
    expect((yield* viewer(body)).status).toBe(403);
  }),
);

it.effect("refuses bodies over 5 MiB and requests outside the limits", () =>
  Effect.gen(function* () {
    const request = yield* webHandler(untouchedFiles, [AuthTerminalOperateScope]);
    const longest = "a".repeat(4096);

    expect((yield* request(" ".repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
    for (const body of [
      "",
      "{",
      "[]",
      JSON.stringify({ cwd: "/" }),
      JSON.stringify({ candidates: [] }),
      JSON.stringify({ cwd: "/", candidates: [1] }),
      resolveBody("relative", ["a"]),
      resolveBody("", ["a"]),
      resolveBody(`/${longest}`, ["a"]),
      resolveBody(
        "/",
        Array.from({ length: 513 }, () => "a"),
      ),
      resolveBody("/", [`${longest}a`]),
    ]) {
      expect((yield* request(body)).status).toBe(400);
    }
  }),
);

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-files-http-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("Warp resolve-paths route", (it) => {
  it.effect("resolves which candidates exist and can be opened", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-files-http-" });
      const home = path.join(root, "home");
      const project = path.join(root, "project");
      yield* fs.makeDirectory(path.join(home, "notes"), { recursive: true });
      yield* fs.makeDirectory(path.join(project, "src"), { recursive: true });
      yield* fs.writeFileString(path.join(project, "src", "main.ts"), "");
      yield* fs.symlink(path.join(project, "src"), path.join(project, "linked"));
      yield* fs.symlink(path.join(project, "gone"), path.join(project, "broken"));
      yield* fs.makeDirectory(config.secretsDir, { recursive: true });
      yield* fs.writeFileString(path.join(config.secretsDir, "token"), "");

      const request = yield* webHandler(
        WarpFiles.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
          Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
          Layer.provide(NodeServices.layer),
        ),
        [AuthTerminalOperateScope],
      );
      const response = yield* request(
        resolveBody(project, [
          "src/main.ts",
          path.join(project, "src"),
          "missing.ts",
          "~",
          "~/notes",
          "../project/src/main.ts",
          "linked",
          "broken",
          path.join(config.secretsDir, "token"),
          "//host/share",
          "src/main.ts\0",
          "",
          "src/main.ts",
        ]),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      const mainFile = { absolutePath: path.join(project, "src", "main.ts"), isDir: false };
      expect(yield* Effect.promise(() => response.json())).toEqual([
        mainFile,
        { absolutePath: path.join(project, "src"), isDir: true },
        null,
        { absolutePath: home, isDir: true },
        { absolutePath: path.join(home, "notes"), isDir: true },
        mainFile,
        { absolutePath: path.join(project, "linked"), isDir: true },
        null,
        null,
        null,
        null,
        null,
        mainFile,
      ]);
    }),
  );
});
