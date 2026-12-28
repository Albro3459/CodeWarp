import { AuthFilesystemReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { FilesErrorReason } from "@t3tools/contracts/files";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { authenticateMediaRequest, failEnvironmentScopeRequired } from "../auth/http.ts";
import * as Files from "../files/Files.ts";

const MAX_CANDIDATES = 512;
const MAX_PATH_LENGTH = 4096;
// Room for a full list of the longest paths and their JSON escaping
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const RESPONSE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const RemotePath = Schema.String.check(
  Schema.isMaxLength(MAX_PATH_LENGTH),
  Schema.makeFilter((path) => path.startsWith("/") && !path.includes("\n") && !path.includes("\0")),
);

const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      socketPath: Schema.String.check(Schema.isMaxLength(MAX_PATH_LENGTH)),
      // Warp's name for the block's host, which the socket must still lead to
      hostname: Schema.NullOr(Schema.String.check(Schema.isMaxLength(255))),
      cwd: RemotePath,
      home: Schema.NullOr(RemotePath),
      candidates: Schema.Array(Schema.String.check(Schema.isMaxLength(MAX_PATH_LENGTH))).check(
        Schema.isMaxLength(MAX_CANDIDATES),
      ),
    }),
  ),
);

const STATUS_BY_REASON: Partial<Record<FilesErrorReason, number>> = {
  denied: 400,
  "host-ended": 410,
};

/**
 * Paths under the mouse in a Warpified SSH session's output that exist on its host, with the
 * host's id and label. The host page can't call RPCs, so it asks here
 */
const resolvePathsHandler = Effect.gen(function* () {
  const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
  if (!session.scopes.includes(AuthFilesystemReadScope)) {
    return yield* failEnvironmentScopeRequired(AuthFilesystemReadScope);
  }
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.result,
  );
  if (body._tag === "Failure") {
    return body.failure.reason._tag === "RequestParseError" &&
      body.failure.reason.reason === "BodyTooLarge"
      ? HttpServerResponse.text("Request is larger than 5 MiB", { status: 413 })
      : HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const input = yield* decodeRequest(body.success).pipe(Effect.option);
  if (input._tag === "None") return HttpServerResponse.text("Bad Request", { status: 400 });
  return yield* (yield* Files.Files).resolveSshPaths(input.value).pipe(
    Effect.map((resolved) =>
      HttpServerResponse.jsonUnsafe(resolved, { headers: RESPONSE_HEADERS }),
    ),
    Effect.catchTags({
      FilesError: (error) =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { reason: error.reason },
            { status: STATUS_BY_REASON[error.reason] ?? 502, headers: RESPONSE_HEADERS },
          ),
        ),
    }),
  );
});

export const layer = HttpRouter.add("POST", "/api/warp/ssh/resolve-paths", resolvePathsHandler);
