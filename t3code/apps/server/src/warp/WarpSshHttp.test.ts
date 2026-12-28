import { expect, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthFilesystemReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { FilesError } from "@t3tools/contracts/files";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as Files from "../files/Files.ts";
import * as WarpSshHttp from "./WarpSshHttp.ts";

it.effect.each([false, true])(
  "protects SSH path responses from caching and MIME sniffing (failed: %s)",
  (failed) =>
    Effect.gen(function* () {
      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            WarpSshHttp.layer.pipe(
              Layer.provideMerge(
                Layer.mock(Files.Files)({
                  resolveSshPaths: () =>
                    failed
                      ? Effect.fail(new FilesError({ reason: "host-ended" }))
                      : Effect.succeed({
                          host: "ssh-0000000000000001" as const,
                          label: "me@box",
                          paths: [],
                        }),
                }),
              ),
              Layer.provideMerge(
                Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                  authenticateWebSocketUpgrade: () =>
                    Effect.succeed({
                      sessionId: AuthSessionId.make("test"),
                      subject: "test",
                      method: "browser-session-cookie",
                      scopes: [AuthTerminalOperateScope, AuthFilesystemReadScope],
                    }),
                }),
              ),
              Layer.provideMerge(NodeHttpPlatform.layer),
              Layer.provideMerge(NodeServices.layer),
            ),
            { disableLogger: true },
          ),
        ),
        ({ dispose }) => Effect.promise(dispose),
      );
      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://t3.test/api/warp/ssh/resolve-paths", {
            method: "POST",
            body: JSON.stringify({
              socketPath: "/socket",
              hostname: null,
              cwd: "/",
              home: null,
              candidates: ["a"],
            }),
          }),
        ),
      );
      expect(response.status).toBe(failed ? 410 : 200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }),
);
