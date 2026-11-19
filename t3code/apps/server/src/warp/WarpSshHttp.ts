import { AuthTerminalOperateScope } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { authenticateMediaRequest } from "../auth/http.ts";
import * as WarpSsh from "./WarpSsh.ts";

const MAX_CANDIDATES = 512;
const MAX_PATH_LENGTH = 4096;
// A 5 MiB file plus room for JSON escaping
const MAX_BODY_BYTES = 6 * 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" };

const SocketPath = Schema.String.check(Schema.isMaxLength(MAX_PATH_LENGTH));
const RemotePath = Schema.String.check(
  Schema.isMaxLength(MAX_PATH_LENGTH),
  Schema.makeFilter((path) => WarpSsh.isRemotePath(path)),
);

const decodeResolve = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      socketPath: SocketPath,
      cwd: RemotePath,
      home: Schema.NullOr(RemotePath),
      candidates: Schema.Array(Schema.String.check(Schema.isMaxLength(MAX_PATH_LENGTH))).check(
        Schema.isMaxLength(MAX_CANDIDATES),
      ),
    }),
  ),
);

const decodeRead = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ socketPath: SocketPath, path: RemotePath })),
);

const decodeWrite = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      socketPath: SocketPath,
      path: RemotePath,
      version: Schema.String.check(
        Schema.isMaxLength(256),
        Schema.makeFilter((version) => version !== "" && !version.includes("\n")),
      ),
      connection: Schema.String.check(Schema.isMaxLength(256)),
      contents: Schema.String,
    }),
  ),
);

const badRequest = () => HttpServerResponse.text("Bad Request", { status: 400 });

/** The body of an authorized request, or the response refusing it */
const readBody = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.result,
  );
  if (body._tag === "Success") return { body: body.success } as const;
  return {
    response:
      body.failure.reason._tag === "RequestParseError" &&
      body.failure.reason.reason === "BodyTooLarge"
        ? HttpServerResponse.text("Request is larger than 6 MiB", { status: 413 })
        : badRequest(),
  } as const;
});

const STATUS_BY_REASON = {
  "invalid-socket": 400,
  ended: 410,
  moved: 412,
  missing: 404,
  "not-file": 422,
  denied: 403,
  "too-large": 413,
  binary: 415,
  failed: 502,
} satisfies Record<WarpSsh.WarpSshErrorReason, number>;

const errorResponse = (error: WarpSsh.WarpSshError) =>
  HttpServerResponse.jsonUnsafe(
    { reason: error.reason, message: error.message },
    { status: STATUS_BY_REASON[error.reason], headers: NO_STORE },
  );

const resolvePathsHandler = Effect.gen(function* () {
  const request = yield* readBody;
  if ("response" in request) return request.response;
  const input = yield* decodeResolve(request.body).pipe(Effect.option);
  if (input._tag === "None") return badRequest();
  return yield* (yield* WarpSsh.WarpSsh).resolvePaths(input.value).pipe(
    Effect.map((resolved) => HttpServerResponse.jsonUnsafe(resolved, { headers: NO_STORE })),
    Effect.catchTags({ WarpSshError: (error) => Effect.succeed(errorResponse(error)) }),
  );
});

const readHandler = Effect.gen(function* () {
  const request = yield* readBody;
  if ("response" in request) return request.response;
  const input = yield* decodeRead(request.body).pipe(Effect.option);
  if (input._tag === "None") return badRequest();
  return yield* (yield* WarpSsh.WarpSsh).read(input.value.socketPath, input.value.path).pipe(
    Effect.map((read) => HttpServerResponse.jsonUnsafe(read, { headers: NO_STORE })),
    Effect.catchTags({ WarpSshError: (error) => Effect.succeed(errorResponse(error)) }),
  );
});

const writeHandler = Effect.gen(function* () {
  const request = yield* readBody;
  if ("response" in request) return request.response;
  const input = yield* decodeWrite(request.body).pipe(Effect.option);
  if (input._tag === "None") return badRequest();
  if (new TextEncoder().encode(input.value.contents).byteLength > WarpSsh.MAX_FILE_BYTES) {
    return HttpServerResponse.text("The file is larger than 5 MiB", { status: 413 });
  }
  return yield* (yield* WarpSsh.WarpSsh).write(input.value).pipe(
    Effect.map((written) =>
      written.status === "saved"
        ? HttpServerResponse.jsonUnsafe({ version: written.version }, { headers: NO_STORE })
        : HttpServerResponse.jsonUnsafe(
            { version: written.version, current: written.current },
            { status: 409, headers: NO_STORE },
          ),
    ),
    Effect.catchTags({ WarpSshError: (error) => Effect.succeed(errorResponse(error)) }),
  );
});

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const ssh = yield* WarpSsh.WarpSsh;
    const provide = <A, E, R>(handler: Effect.Effect<A, E, R>) =>
      handler.pipe(Effect.provideService(WarpSsh.WarpSsh, ssh));
    yield* router.add("POST", "/api/warp/ssh/resolve-paths", provide(resolvePathsHandler));
    yield* router.add("POST", "/api/warp/ssh/read", provide(readHandler));
    yield* router.add("PUT", "/api/warp/ssh/file", provide(writeHandler));
  }),
);
