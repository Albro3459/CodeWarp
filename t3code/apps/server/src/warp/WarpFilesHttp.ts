import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { isAbsolutePath } from "@t3tools/shared/path";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { authenticateMediaRequest } from "../auth/http.ts";
import * as WarpFiles from "./WarpFiles.ts";

const MAX_CANDIDATES = 512;
const MAX_PATH_LENGTH = 4096;
// Room for a full list of the longest paths, with JSON escaping doubling Windows backslashes
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const RESPONSE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      cwd: Schema.String.check(
        Schema.isMaxLength(MAX_PATH_LENGTH),
        Schema.makeFilter((cwd) => isAbsolutePath(cwd)),
      ),
      candidates: Schema.Array(Schema.String.check(Schema.isMaxLength(MAX_PATH_LENGTH))).check(
        Schema.isMaxLength(MAX_CANDIDATES),
      ),
    }),
  ),
);

const resolvePathsHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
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
  const resolved = yield* (yield* WarpFiles.WarpFiles).resolvePaths(
    input.value.cwd,
    input.value.candidates,
  );
  return HttpServerResponse.jsonUnsafe(resolved, { headers: RESPONSE_HEADERS });
});

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const files = yield* WarpFiles.WarpFiles;
    yield* router.add(
      "POST",
      "/api/warp/resolve-paths",
      resolvePathsHandler.pipe(Effect.provideService(WarpFiles.WarpFiles, files)),
    );
  }),
);
