import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { authenticateMediaRequest } from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import * as WarpBlocks from "./WarpBlocks.ts";

const BLOCKS_ROUTE = "/api/warp/blocks";
const BLOCK_ROUTE_PREFIX = `${BLOCKS_ROUTE}/`;
const MAX_BLOCK_BYTES = 8 * 1024 * 1024;
const RESPONSE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const badRequest = () => Effect.succeed(HttpServerResponse.text("Bad Request", { status: 400 }));

// GET /api/warp/blocks?panes=<a,b,...>
const getHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const url = requestUrl(yield* HttpServerRequest.HttpServerRequest);
  const panes = Option.isSome(url) ? (url.value.searchParams.get("panes") ?? "") : "";
  const blocks = yield* (yield* WarpBlocks.WarpBlocks).get(panes.split(","));
  return HttpServerResponse.text(blocks, {
    contentType: "application/json",
    headers: RESPONSE_HEADERS,
  });
}).pipe(Effect.catchTags({ WarpBlocksInvalidError: badRequest }));

// POST /api/warp/blocks/<pane> with one finished block, as Warp hands it to the host page
const postHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BLOCK_BYTES)),
    Effect.result,
  );
  if (body._tag === "Failure") {
    return body.failure.reason._tag === "RequestParseError" &&
      body.failure.reason.reason === "BodyTooLarge"
      ? HttpServerResponse.text("Block is larger than 8 MiB", { status: 413 })
      : HttpServerResponse.text("Bad Request", { status: 400 });
  }
  // Read still encoded, so an encoded slash or dot fails the pane id check. A path that URL parsing
  // moved out of the prefix gets `/`, which the check refuses too
  const url = requestUrl(request);
  const paneId =
    Option.isSome(url) && url.value.pathname.startsWith(BLOCK_ROUTE_PREFIX)
      ? url.value.pathname.slice(BLOCK_ROUTE_PREFIX.length)
      : "/";
  yield* (yield* WarpBlocks.WarpBlocks).add(paneId, body.success);
  return HttpServerResponse.empty({ status: 204 });
}).pipe(Effect.catchTags({ WarpBlocksInvalidError: badRequest }));

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const blocks = yield* WarpBlocks.WarpBlocks;
    const provide = Effect.provideService(WarpBlocks.WarpBlocks, blocks);
    yield* router.add("GET", BLOCKS_ROUTE, provide(getHandler));
    yield* router.add("POST", `${BLOCK_ROUTE_PREFIX}*`, provide(postHandler));
  }),
);
