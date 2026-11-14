import { AuthTerminalOperateScope } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { authenticateMediaRequest } from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import * as WarpLayout from "./WarpLayout.ts";

const LAYOUT_ROUTE_PREFIX = "/api/warp/layout/";
const MAX_LAYOUT_BYTES = 4 * 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" };

const badRequest = () => Effect.succeed(HttpServerResponse.text("Bad Request", { status: 400 }));

// Read still encoded, so an encoded slash or dot fails the tab id check. A path that URL parsing
// moved out of the prefix (`%2e%2e`) gets `/`, which the check refuses too.
const tabIdFromRequest = Effect.gen(function* () {
  const url = requestUrl(yield* HttpServerRequest.HttpServerRequest);
  return Option.isSome(url) && url.value.pathname.startsWith(LAYOUT_ROUTE_PREFIX)
    ? url.value.pathname.slice(LAYOUT_ROUTE_PREFIX.length)
    : "/";
});

// The router already gives `/api/warp/layout/` to the wildcard route, so the list shares it
const getHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const warpLayout = yield* WarpLayout.WarpLayout;
  const tabId = yield* tabIdFromRequest;
  if (tabId === "") {
    return HttpServerResponse.jsonUnsafe(yield* warpLayout.list, { headers: NO_STORE });
  }
  const layout = yield* warpLayout.get(tabId);
  return layout === undefined
    ? HttpServerResponse.text("Not Found", { status: 404, headers: NO_STORE })
    : HttpServerResponse.text(layout, { contentType: "application/json", headers: NO_STORE });
}).pipe(Effect.catchTags({ WarpLayoutInvalidError: badRequest }));

const putHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_LAYOUT_BYTES)),
    Effect.result,
  );
  if (body._tag === "Failure") {
    return body.failure.reason._tag === "RequestParseError" &&
      body.failure.reason.reason === "BodyTooLarge"
      ? HttpServerResponse.text("Layout is larger than 4 MiB", { status: 413 })
      : HttpServerResponse.text("Bad Request", { status: 400 });
  }
  yield* (yield* WarpLayout.WarpLayout).put(yield* tabIdFromRequest, body.success);
  return HttpServerResponse.empty({ status: 204 });
}).pipe(Effect.catchTags({ WarpLayoutInvalidError: badRequest }));

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const layouts = yield* WarpLayout.WarpLayout;
    const provide = Effect.provideService(WarpLayout.WarpLayout, layouts);
    yield* router.add("GET", `${LAYOUT_ROUTE_PREFIX}*`, provide(getHandler));
    yield* router.add("PUT", `${LAYOUT_ROUTE_PREFIX}*`, provide(putHandler));
  }),
);
